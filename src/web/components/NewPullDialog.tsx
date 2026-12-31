/**
 * Open a pull request from a worktree's branch without going to GitHub (ADR 0013): pick the base,
 * write the title and description (from the template, or drafted by AI), see the commits and files
 * it will contain, and create it. The branch is pushed first when it needs to be.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GitPullRequestArrow, Sparkles, TriangleAlert } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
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
import type { CreatedPull, PullPlan } from "../../shared/types.ts";
import { useAiFlash } from "../aiFlash.ts";
import { post, useConfig, useIssueOptions, usePullPlan } from "../api.ts";
import { isDraftedFor, isText, useDraft, worktreeDraftKey } from "../drafts.ts";
import { navigate, pullHref } from "../route.ts";
import { searchesChanged, updateSearches, viewerLogin } from "../searchCache.ts";
import { showToast, tracked } from "../toast.ts";
import { ErrorText, Field, RestoredDraft, SELECT, Toggles, toggled } from "./form.tsx";
import { MarkdownRepo } from "./Markdown.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { CommitFileDiff, lineCounts } from "./RepoCommits.tsx";
import { StackList, stackPlanInWords } from "./StackList.tsx";
import { KIND } from "./WorktreeChanges.tsx";

/** A branch name as a title: the last part, words split at dashes and underscores, capitalised. */
export function branchTitle(branch: string): string {
  const name = branch
    .slice(branch.lastIndexOf("/") + 1)
    .replace(/[-_]+/g, " ")
    .trim();
  return name ? `${name.charAt(0).toUpperCase()}${name.slice(1)}` : branch;
}

/** The title a new pull request starts with: the subject of its one commit, else the branch made readable. */
export function defaultPullTitle(plan: PullPlan): string {
  const only = plan.commits.length === 1 ? plan.commits[0] : undefined;
  return only ? only.subject : branchTitle(plan.head);
}

/**
 * `body` with "Closes #N" in front for the linked issue `closes`, unless it already closes that
 * issue with one of GitHub's keywords (close, fix, resolve and their forms).
 */
export function withCloses(body: string, closes: number | null): string {
  if (!closes) return body;
  const keyword = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+#${closes}\\b`, "i");
  if (keyword.test(body)) return body;
  return [`Closes #${closes}`, body].filter(Boolean).join("\n\n");
}

/** The description a new pull request starts with: "Closes #N" for a linked issue, then the template. */
export function defaultPullBody(plan: PullPlan): string {
  return withCloses(plan.template ?? "", plan.closes);
}

/** Where the starting description came from, for its label: ", from the template" and the like, or "". */
export function bodySource(plan: PullPlan): string {
  const parts = [plan.template !== null && "the template", plan.closes && "the linked issue"].filter(Boolean);
  return parts.length > 0 ? `, from ${parts.join(" and ")}` : "";
}

/** What the user should know before creating it; none of these stops it, except an existing pull request. */
export function pullWarnings(plan: PullPlan): string[] {
  const warnings: string[] = [];
  if (plan.target === plan.slug && plan.remoteBranch === plan.base) {
    warnings.push(
      plan.remoteBranch === plan.head
        ? "The branch is the base branch."
        : `${plan.head} tracks origin/${plan.base}, the base branch; push it to a branch of its own first.`,
    );
  } else if (plan.remoteBranch !== plan.head) {
    warnings.push(`${plan.head} tracks origin/${plan.remoteBranch}, so the pull request is from ${plan.remoteBranch}.`);
  }
  if (!plan.mergeBase) {
    warnings.push(`This clone has no copy of ${plan.base} from ${plan.target}; fetch to see what will be in it.`);
  } else if (plan.commits.length === 0) warnings.push(`${plan.head} has no commits that ${plan.base} lacks.`);
  if (plan.behind > 0) {
    warnings.push(`${plan.head} is ${plan.behind} commit${plan.behind === 1 ? "" : "s"} behind ${plan.base}.`);
  }
  if (plan.uncommitted > 0) {
    warnings.push(
      `${plan.uncommitted} file${plan.uncommitted === 1 ? " has" : "s have"} changes that are not committed and will not be part of it.`,
    );
  }
  return warnings;
}

/** The dialog that opens a pull request from the branch of the worktree at `path`. */
export function NewPullDialog({
  path,
  onClose,
  resumeBranch,
  followUp,
}: {
  path: string;
  onClose: () => void;
  resumeBranch?: string;
  followUp?: { target: string; base: string; branch: string; title: string; reference: string };
}) {
  // empty target and base ask the server for its defaults
  const [target, setTarget] = useState(followUp?.target ?? "");
  const [base, setBase] = useState(followUp?.base ?? "");
  const plan = usePullPlan(path, target, base);
  const data = plan.data;
  const resuming = resumeBranch !== undefined;
  const expectedBranch = resumeBranch ?? followUp?.branch;
  // null until typed or drafted: until then they follow the plan; kept per branch until it is created
  const draftKey = `${worktreeDraftKey("new-pull", path)}:${data?.head ?? ""}`;
  const [title, setTitle, titleRestored] = useDraft(`${draftKey}:title`, isText);
  const [body, setBody, bodyRestored] = useDraft(`${draftKey}:body`, isText);
  /** Where the AI draft in the form was written for; null without one. */
  const [draftedFor, setDraftedFor] = useDraft(`${draftKey}:drafted-for`, isDraftedFor);
  const { flashing, flash, clear } = useAiFlash();
  // opened elsewhere, such as on GitHub: nothing is left to create from the draft
  const existing = data?.existing !== null && data?.existing !== undefined;
  useEffect(() => {
    if (!existing || resumeBranch !== undefined) return;
    setTitle(null);
    setBody(null);
    setDraftedFor(null);
  }, [existing, resumeBranch, setTitle, setBody, setDraftedFor]);
  const [draft, setDraft] = useState(false);
  const [stack, setStack] = useState(false);
  const [reviewers, setReviewers] = useState<Set<string>>(new Set());
  const [labels, setLabels] = useState<Set<string>>(new Set());
  const [assignees, setAssignees] = useState<Set<string>>(new Set());
  const [openFile, setOpenFile] = useState<string | null>(null);

  const options = useIssueOptions(data?.target ?? null);
  const client = useQueryClient();
  const config = useConfig();
  const aiOn = config !== undefined && config.summaryAi.provider !== "none";
  const withReference = (text: string) => [followUp?.reference, text].filter(Boolean).join("\n\n");
  const shownTitle = title ?? followUp?.title ?? (data ? defaultPullTitle(data) : "");
  const shownBody = body ?? withReference(data ? defaultPullBody(data) : "");

  // the repo and branch chosen now, which a draft being written may no longer be for
  const destination = `${target || (data?.target ?? "")}:${base || (data?.base ?? "")}`;
  const latest = useRef(destination);
  latest.current = destination;
  const write = useMutation({
    onMutate: () => clear("draft"),
    mutationFn: (_sentFor: string) =>
      post<{ title: string; body: string; provider: string }>("/api/pull/draft", {
        path,
        target: data?.target,
        base: data?.base,
      }),
    onSuccess: (answer, sentFor) => {
      if (sentFor !== latest.current) {
        showToast("info", "The base branch changed while the text was being written, so it was not used");
        return;
      }
      flash("draft");
      setDraftedFor({ destination: sentFor });
      setTitle(answer.title);
      // the draft knows nothing of the linked issue, so its "Closes #N" is kept
      setBody(withReference(withCloses(answer.body, data?.closes ?? null)));
    },
  });
  /** Keep the original pull request in history when the composer opened from its follow-up dialog. */
  const openPull = (slug: string, number: number) => navigate(pullHref(slug, number), !followUp);
  // a dialog gone by the time GitHub answers (the user went back) leaves the page alone; the toast says it was created
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const stackPlan = data?.stackPlan ?? null;
  const below = stackPlan?.under.at(-1);
  const stacking = stack && stackPlan && !stackPlan.blocked ? stackPlan : null;
  const create = useMutation({
    mutationFn: () =>
      tracked(
        () =>
          post<CreatedPull>("/api/pull/create", {
            path,
            expectedBranch,
            target: data?.target,
            base: data?.base,
            title: shownTitle.trim(),
            body: shownBody,
            draft,
            ...(stacking ? { stackOn: stacking.under.map((pull) => pull.number) } : {}),
            reviewers: [...reviewers],
            labels: [...labels],
            assignees: [...assignees],
          }),
        data?.needsPush ? "Pushing and creating the pull request" : "Creating the pull request",
        (created) =>
          created.existing
            ? `Pull request #${created.number} in ${created.slug} was already open`
            : `Created pull request #${created.number} in ${created.slug}`,
        { history: true },
      ),
    onSuccess: (created) => {
      setTitle(null);
      setBody(null);
      setDraftedFor(null);
      // listed at once, as GitHub search finds a new pull request only a while later; when a step
      // after creating it failed (a label or reviewer refused), only GitHub knows what it has
      if (created.existing || created.warnings.length > 0) searchesChanged(client);
      else {
        const known = options.data?.labels ?? [];
        updateSearches(
          client,
          "pulls",
          {
            slug: created.slug,
            number: created.number,
            url: created.url,
            title: shownTitle,
            state: "open",
            isDraft: draft,
            updatedAt: new Date().toISOString(),
            author: viewerLogin(client),
            assignees: [...assignees],
            labels: known.filter((label) => labels.has(label.name)),
          },
          true,
        );
      }
      if (created.warnings.length === 0 && mounted.current) openPull(created.slug, created.number);
    },
  });

  const chooseBase = (next: string) => {
    setBase(next);
    // another base is another stack, or none
    setStack(false);
  };
  const chooseTarget = (next: string) => {
    setTarget(next);
    chooseBase("");
    // labels and people belong to one repo
    setReviewers(new Set());
    setLabels(new Set());
    setAssignees(new Set());
  };

  const targetMatches = data !== undefined && (target === "" || data.target === target);
  const targetChosen = !resuming || data?.targets.length === 1 || target !== "";
  const destinationReady =
    targetMatches &&
    targetChosen &&
    (!resuming || base !== "") &&
    (expectedBranch === undefined || data.head === expectedBranch) &&
    (base === "" || data.base === base) &&
    plan.isSuccess &&
    !plan.isPlaceholderData;
  const sameBranch = data !== undefined && data.target === data.slug && data.remoteBranch === data.base;
  const ready = destinationReady && !data.existing && !sameBranch && shownTitle.trim() !== "" && !create.isPending;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready) create.mutate();
  };
  const people = (options.data?.assignees ?? []).map((name) => ({ name }));
  const opened = data?.files.find((file) => file.path === openFile) ?? null;

  return (
    // kept open while it is created, so the new pull request opens from where it was asked for
    <Dialog open onOpenChange={(next) => !next && !create.isPending && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>New pull request</DialogTitle>
          <DialogDescription>
            {data ? (
              <>
                From <span className="font-mono">{data.head}</span>
                {destinationReady && (
                  <>
                    {" into "}
                    <span className="font-mono">
                      {data.target === data.slug ? "" : `${data.target}:`}
                      {data.base}
                    </span>
                    {data.needsPush && ", pushing the branch first"}
                  </>
                )}
                .
              </>
            ) : (
              "Created on GitHub straight away."
            )}
          </DialogDescription>
        </DialogHeader>

        {create.data ? (
          <div className="space-y-3">
            <p className="text-sm">
              Created {create.data.slug}#{create.data.number}, but not everything went through:
            </p>
            <ul className="list-disc space-y-1 pl-5 text-sm text-warn">
              {create.data.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
            <DialogFooter>
              <Button onClick={() => create.data && openPull(create.data.slug, create.data.number)}>
                Open the pull request
              </Button>
            </DialogFooter>
          </div>
        ) : data && expectedBranch !== undefined && data.head !== expectedBranch ? (
          <p role="status">
            The worktree moved to another branch.{resuming && " You can recover the saved text from Drafts."}
          </p>
        ) : !data ? (
          plan.error ? (
            <ErrorText error={plan.error} />
          ) : (
            <p className="text-sm text-muted-foreground">Reading the branch</p>
          )
        ) : (
          <form
            onSubmit={submit}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              if (event.metaKey || event.ctrlKey) submit(event);
              // Enter in the title must not create it before the rest is filled in
              else if (event.target instanceof HTMLInputElement) event.preventDefault();
            }}
            className="min-w-0 space-y-3"
          >
            <div className="grid gap-3 sm:grid-cols-2">
              {data.targets.length > 1 && (
                <Field label="Repository">
                  <select
                    className={SELECT}
                    value={target || (resuming ? "" : data.target)}
                    onChange={(event) => chooseTarget(event.target.value)}
                  >
                    {resuming && (
                      <option value="" disabled>
                        Choose a repository
                      </option>
                    )}
                    {data.targets.map((name) => (
                      <option key={name} value={name}>
                        {name}
                        {name === data.slug ? " (this fork)" : " (parent)"}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              <Field label="Into branch">
                <select
                  className={SELECT}
                  value={base || (resuming ? "" : data.base)}
                  disabled={!targetChosen || !targetMatches}
                  onChange={(event) => chooseBase(event.target.value)}
                >
                  {resuming && (
                    <option value="" disabled>
                      Choose a base branch
                    </option>
                  )}
                  {data.baseBranches.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </Field>
            </div>

            {plan.isPlaceholderData && (
              <p role="status" className="text-xs text-muted-foreground">
                Reading the destination
              </p>
            )}
            {targetChosen && targetMatches && data.existing && (
              <p className="flex items-center gap-1.5 rounded-md border border-warn/40 bg-warn/10 px-2 py-1.5 text-sm">
                <GitPullRequestArrow className="size-4 shrink-0" />
                {data.head} already has an open pull request:{" "}
                <a className="font-medium underline" href={pullHref(data.target, data.existing.number)}>
                  #{data.existing.number}
                </a>
              </p>
            )}
            {pullWarnings(data).map((warning) => (
              <p key={warning} className="flex items-start gap-1.5 text-xs text-warn">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0" /> {warning}
              </p>
            ))}

            <RestoredDraft
              restored={titleRestored ?? bodyRestored}
              onDiscard={() => {
                setTitle(null);
                setBody(null);
              }}
            />
            {draftedFor !== null && draftedFor.destination !== destination && (title !== null || body !== null) && (
              <p role="status" className="flex items-start gap-1.5 text-xs text-warn">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0" /> The AI text below was written for{" "}
                {draftedFor.destination.slice(draftedFor.destination.indexOf(":") + 1)}. Write it again to match the new
                base, or edit it.
              </p>
            )}
            <Field label="Title">
              <div className="flex gap-1">
                <Input
                  data-draft-key={`${draftKey}:title`}
                  className={write.isPending ? "ai-writing" : flashing.has("draft") ? "ai-written" : undefined}
                  value={shownTitle}
                  onChange={(event) => setTitle(event.target.value)}
                  autoFocus
                />
                {aiOn && (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    aria-label="Write the title and description with AI"
                    title="Write the title and description with AI from the commits and the diff"
                    disabled={!destinationReady || write.isPending || data.commits.length === 0}
                    onClick={() => write.mutate(destination)}
                  >
                    <Sparkles className={cn(write.isPending && "animate-pulse")} />
                  </Button>
                )}
              </div>
            </Field>
            <MarkdownRepo value={data.target}>
              <MarkdownEditor
                data-draft-key={`${draftKey}:body`}
                label={`Description (markdown${body === null ? bodySource(data) : ""})`}
                className="min-h-40 font-mono text-xs"
                activityClassName={write.isPending ? "ai-writing" : flashing.has("draft") ? "ai-written" : undefined}
                value={shownBody}
                onChange={setBody}
                images={false}
              />
            </MarkdownRepo>
            <label className="flex items-center gap-1.5 text-sm">
              <input type="checkbox" checked={draft} onChange={(event) => setDraft(event.target.checked)} />
              Draft (not ready for review yet)
            </label>
            {destinationReady && stackPlan && (
              <div className="space-y-2">
                <label className="flex items-center gap-1.5 text-sm">
                  <input
                    type="checkbox"
                    checked={stacking !== null}
                    disabled={stackPlan.blocked !== null}
                    onChange={(event) => setStack(event.target.checked)}
                  />
                  {below ? `Stack on #${below.number} on GitHub` : "Stack on GitHub"}
                </label>
                {(stacking || stackPlan.blocked) && (
                  <p className="text-xs text-muted-foreground">{stackPlanInWords(stackPlan)}</p>
                )}
                {stacking && (
                  <StackList
                    slug={data.target}
                    pulls={stacking.under}
                    base={stacking.base}
                    top={shownTitle.trim() || "This pull request"}
                  />
                )}
              </div>
            )}
            <Toggles
              label="Reviewers"
              options={people}
              chosen={reviewers}
              onToggle={(name) => setReviewers((old) => toggled(old, name))}
            />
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
              options={people}
              chosen={assignees}
              onToggle={(name) => setAssignees((old) => toggled(old, name))}
            />

            {data.commits.length > 0 && (
              <details className="rounded-lg border">
                <summary className="cursor-pointer px-3 py-2 text-sm">
                  {data.commits.length}
                  {data.moreCommits ? "+" : ""} commit{data.commits.length === 1 ? "" : "s"}, {data.files.length}{" "}
                  changed file{data.files.length === 1 ? "" : "s"}
                </summary>
                <ul className="max-h-40 divide-y overflow-y-auto border-t text-xs">
                  {data.commits.map((commit) => (
                    <li key={commit.sha} className="flex gap-2 px-3 py-1">
                      <span className="font-mono text-muted-foreground">{commit.shortSha}</span>
                      <span className="truncate">{commit.subject}</span>
                      <span className="ml-auto shrink-0 text-muted-foreground">{commit.author}</span>
                    </li>
                  ))}
                </ul>
                <ul className="max-h-48 divide-y overflow-y-auto border-t text-xs">
                  {data.files.map((file) => (
                    <li key={file.path}>
                      <button
                        type="button"
                        aria-pressed={file.path === openFile}
                        onClick={() => setOpenFile(file.path === openFile ? null : file.path)}
                        className={cn(
                          "flex w-full items-center gap-2 px-3 py-1 text-left hover:bg-muted/50",
                          file.path === openFile && "bg-muted",
                        )}
                      >
                        <span className={cn("w-3 font-mono", KIND[file.kind].className)}>{KIND[file.kind].letter}</span>
                        <span className="truncate font-mono">{file.path}</span>
                        <span className="ml-auto shrink-0">
                          {lineCounts(file.additions, file.deletions, file.path)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                {opened && data.mergeBase && (
                  <div className="max-h-[28rem] overflow-auto border-t">
                    <CommitFileDiff
                      key={opened.path}
                      path={path}
                      sha={data.headSha}
                      base={data.mergeBase}
                      file={opened}
                      diffStyle="unified"
                    />
                  </div>
                )}
              </details>
            )}

            <ErrorText error={plan.error ?? options.error ?? write.error} history={!plan.error && !options.error} />
            <DialogFooter>
              <Button type="button" variant="outline" disabled={create.isPending} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={!ready} title="Ctrl or Cmd + Enter">
                {create.isPending
                  ? data.needsPush
                    ? "Pushing and creating"
                    : "Creating"
                  : draft
                    ? "Create draft pull request"
                    : "Create pull request"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
