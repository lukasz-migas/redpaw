/**
 * The release train: the repos on the board that publish a package, upstream first, with what each
 * has had since its latest tag, a plain tag to push where CI releases on one (ADR 0020), and a
 * release draft to open on GitHub. A release run (ADR 0021) releases several of them in order.
 */

import { useMutation } from "@tanstack/react-query";
import { GitPullRequest, RefreshCw, Rocket, Sparkles, Tag } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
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
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import type { RepoRow } from "../../shared/board.ts";
import { groupRows } from "../../shared/groups.ts";
import { changelog, draftTagRefusal, tagRefusal, tagRunsUrl } from "../../shared/releases.ts";
import {
  AI_PROVIDERS,
  type ReleaseMode,
  type ReleaseRepo,
  type ReleaseState,
  type RepoGroup,
} from "../../shared/types.ts";
import { useAiFlash } from "../aiFlash.ts";
import {
  ago,
  post,
  useConfig,
  useFetchReleases,
  useReleaseDraftStatus,
  useReleaseLinks,
  useReleaseRun,
  useReleases,
  useSaveReleaseDraft,
} from "../api.ts";
import { isText, useDraft } from "../drafts.ts";
import { repoHref, setHashQuery, useHashQuery } from "../route.ts";
import { Counted, FilterBox } from "./FilterBox.tsx";
import { ErrorText, RestoredDraft } from "./form.tsx";
import { MarkdownRepo } from "./Markdown.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { ReleaseLoading } from "./PageLoading.tsx";
import { ExpectedReleaseAssets, GitHubReleaseLink, ReleaseTarget, SavedRelease } from "./ReleaseDraft.tsx";
import { PlanDialog, RunPanel } from "./ReleaseRun.tsx";
import { STATE, STATES, StateBadge, StateIcon } from "./releaseState.tsx";
import { ChecksLink } from "./status.tsx";
import { VersionDrift } from "./VersionDrift.tsx";

/** How a repo releases, and what happens once its tag is pushed. */
const MODE: Record<ReleaseMode, { label: string; after: string }> = {
  "ci-release": {
    label: "CI tests, publishes and makes the GitHub release when the tag is pushed",
    after:
      "The release workflow then tests, publishes and makes the GitHub release. If it fails, the tag stays; fix and push the next version.",
  },
  "ci-publish": {
    label: "CI publishes when the tag is pushed; the GitHub release is made by hand",
    after: "The workflow then publishes the package. Draft the GitHub release afterwards if you want one.",
  },
  manual: {
    label: "GitHub release is made by hand",
    after: "You can prepare a GitHub draft and publish it separately.",
  },
};

/** The releases in a state ("all" for any) whose repo or package name contains `needle`, in train order. */
export function filterReleases(releases: ReleaseRepo[], state: ReleaseState | "all", needle: string): ReleaseRepo[] {
  const text = needle.trim().toLowerCase();
  return releases.filter(
    (release) =>
      (state === "all" || release.state === state) &&
      (!text ||
        [release.name, release.slug ?? "", ...release.packages.map((pkg) => pkg.name)].some((name) =>
          name.toLowerCase().includes(text),
        )),
  );
}

/** "a (>=1.0), b" for a list of linked repos. */
function linkList(links: ReleaseRepo["needs"]): string {
  return links.map((link) => (link.spec ? `${link.name} ${link.spec}` : link.name)).join(", ");
}

/** One repo of the train: its state, what it has had since its tag, and the release draft. */
export function ReleaseCard({
  release,
  now,
  defaultOpen = false,
  initialTag,
}: {
  release: ReleaseRepo;
  now: number;
  /** Show the release draft without a click. */
  defaultOpen?: boolean;
  initialTag?: string;
}) {
  const config = useConfig();
  const run = useReleaseRun();
  // a repo of a running release run has its tag pushed by the run, not from here
  const inRun = run?.state === "running" && run.repos.some((repo) => repo.key === release.key);
  const [open, setOpen] = useState(defaultOpen);
  const [pushed, setPushed] = useState<string | null>(null);
  const [pickedTag, setPickedTag] = useState<string | null>(initialTag ?? null);
  const tag = pickedTag ?? pushed ?? (release.commitCount === 0 ? (release.tag ?? release.nextTag) : release.nextTag);
  const name = tag.trim();
  const [checkedTag, setCheckedTag] = useState(name);
  useEffect(() => {
    if (!open || name === checkedTag) return;
    const timer = window.setTimeout(() => setCheckedTag(name), 350);
    return () => window.clearTimeout(timer);
  }, [open, name, checkedTag]);
  const links = useReleaseLinks(release.key, Boolean(release.slug));
  const listed = (links.data ?? []).filter((item) => item.draft || item.tag === name || item.tag === release.tag);
  const status = useReleaseDraftStatus(release.key, open && release.slug && checkedTag === name ? name : null);
  const saved = status.data?.release;
  const latestRelease = saved?.tag === release.tag ? saved : listed.find((item) => item.tag === release.tag);
  const save = useSaveReleaseDraft(release.key);
  const canPrepare = release.mode !== "ci-release" && !release.error;
  const ownsDraft = canPrepare && !inRun;
  const assessedSha = name === release.tag ? (release.tagSha ?? release.sha) : release.sha;
  const targetMismatch = Boolean(status.data?.tagSha && status.data.tagSha !== assessedSha);
  const more = release.commitCount - release.commits.length;
  // the changelog until edited or rewritten by AI; kept for the commit being released
  const draftKey = `release:${release.key}:${assessedSha ?? ""}:notes`;
  const [edited, setNotes, restored] = useDraft(draftKey, isText);
  const prepared =
    assessedSha === release.sha
      ? changelog(release.commits) + (more > 0 ? `\n\n...and ${more} older commits` : "")
      : "";
  const notes = edited ?? prepared;
  const expected = config?.releaseAssets?.[release.slug?.toLowerCase() ?? ""] ?? [];
  const fetchTags = useFetchReleases();
  const fetchClone = fetchTags.mutate;
  const [awaitingTag, setAwaitingTag] = useState<string | null>(null);
  useEffect(() => {
    if (!awaitingTag) return;
    if (awaitingTag === release.tag) {
      setAwaitingTag(null);
      return;
    }
    const onFocus = () => {
      setAwaitingTag(null);
      fetchClone(release.key);
    };
    window.addEventListener("focus", onFocus, { once: true });
    return () => window.removeEventListener("focus", onFocus);
  }, [awaitingTag, release.tag, release.key, fetchClone]);
  const { flashing, flash, clear } = useAiFlash();
  const rewrite = useMutation({
    onMutate: () => clear("notes"),
    mutationFn: () => post<{ summary: string }>("/api/releases/changelog", { key: release.key }),
    onSuccess: (data) => {
      setNotes(data.summary);
      flash("notes");
    },
  });
  const aiOn = config !== undefined && config.summaryAi.provider !== "none";
  const [confirming, setConfirming] = useState(false);
  const pushTag = useMutation({
    mutationFn: (name: string) => post("/api/releases/tag", { key: release.key, sha: release.sha, tag: name }),
    onSuccess: (_, name) => {
      setConfirming(false);
      setPushed(name);
      if (release.mode !== "ci-release" && edited === null && !saved) setNotes(notes);
      // bring the new tag down, so the card moves on to released
      fetchClone(release.key);
      void links.refetch();
    },
  });
  const draftRefusal = draftTagRefusal(saved, release.sha);
  const refusal = tagRefusal(release, name) ?? draftRefusal;
  const ciReleases = release.mode !== "manual";
  const required = release.needs.filter((link) => !link.optional);
  const optional = release.needs.filter((link) => link.optional);
  const selectTag = (value: string) => {
    setPickedTag(value);
    save.reset();
    rewrite.reset();
  };

  return (
    <li className="space-y-1.5 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <a
          href={repoHref(release.key)}
          data-row={release.slug ? `https://github.com/${release.slug}` : ""}
          className="font-medium hover:underline"
        >
          {release.name}
        </a>
        {release.state === "released" && latestRelease?.draft ? (
          <Badge variant="outline">tagged</Badge>
        ) : (
          <StateBadge release={release} />
        )}
        {release.cycle.length > 0 && (
          <Badge variant="outline" title="These repos depend on each other, so their order is a guess">
            dependency cycle
          </Badge>
        )}
        <span className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
          {release.openPulls > 0 && (
            <span className="flex items-center gap-0.5" title={`Open pull requests into ${release.defaultBranch}`}>
              <GitPullRequest className="size-3" /> {release.openPulls}
            </span>
          )}
          <ChecksLink repoKey={release.key} state={release.checks} />
        </span>
      </div>
      <div className="text-xs text-muted-foreground">
        {release.tag ? (
          <>
            <span className="font-mono">{release.tag}</span>
            {release.tagDate && `, ${ago(release.tagDate, now)} ago`}
          </>
        ) : (
          "never tagged"
        )}
        {release.commitCount > 0 &&
          `, ${release.commitCount} commit${release.commitCount === 1 ? "" : "s"} on ${release.defaultBranch ?? "HEAD"} since`}
        {release.packages.map((pkg) => ` - ${pkg.name}${pkg.version ? ` ${pkg.version}` : ""}`).join("")}
      </div>
      <div className="text-xs text-muted-foreground">
        {release.sha ? (
          <>
            Assessing <span className="font-mono">{release.sha.slice(0, 7)}</span>
          </>
        ) : (
          "No commit to assess"
        )}
        {release.fetchedAt ? `, last fetched ${ago(release.fetchedAt, now)} ago` : ", never fetched"}
      </div>
      {release.checksNote && <div className="text-xs text-muted-foreground">{release.checksNote}</div>}
      {required.length > 0 && <div className="text-xs text-muted-foreground">Needs {linkList(required)}</div>}
      {optional.length > 0 && <div className="text-xs text-muted-foreground">Optionally uses {linkList(optional)}</div>}
      {release.neededBy.length > 0 && (
        <div className="text-xs text-muted-foreground">
          Used by{" "}
          {release.neededBy
            .map(
              (link) =>
                `${link.spec ? `${link.name} (asks ${link.spec})` : link.name}${link.optional ? " optionally" : ""}`,
            )
            .join(", ")}
        </div>
      )}
      {release.cycle.length > 0 && (
        <div className="text-xs text-muted-foreground">
          Dependency cycle: {release.cycle.join(" -> ")}. Each needs the next released first, so break the loop by
          making one link optional or releasing them together.
        </div>
      )}
      {release.error && <p className="text-xs text-destructive">{release.error}</p>}
      {pushed && (
        <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          <span>
            Pushed <span className="font-mono">{pushed}</span>.
          </span>
          {release.slug && (
            <a className="underline" href={tagRunsUrl(release.slug, pushed)} target="_blank" rel="noreferrer">
              Follow its workflow runs
            </a>
          )}
        </div>
      )}
      {!open && listed.length > 0 && (
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
          {listed.map((item) => (
            <GitHubReleaseLink key={item.id} release={item} includeTag />
          ))}
        </div>
      )}
      {(release.commitCount > 0 || release.slug) && (
        <div className="space-y-2">
          <Button variant="ghost" size="xs" onClick={() => setOpen(!open)}>
            {open ? "Hide release details" : "Release details"}
          </Button>
          {!open && <ErrorText error={links.error} />}
          {open && (
            <div className="space-y-2">
              <div className="text-xs text-muted-foreground">
                {MODE[release.mode].label}
                {ciReleases && ` (tags ${release.tagFilters.map((filter) => filter.join(", ")).join(" or ")})`}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Input
                  aria-label="Tag"
                  className="w-32 font-mono pointer-coarse:h-11"
                  value={tag}
                  disabled={save.isPending || rewrite.isPending || pushTag.isPending}
                  onChange={(event) => selectTag(event.target.value)}
                />
                {aiOn && canPrepare && !saved && assessedSha === release.sha && release.commitCount > 0 && (
                  <Button
                    variant="outline"
                    size="control"
                    disabled={rewrite.isPending}
                    title={`Sends the commit messages to ${AI_PROVIDERS[config.summaryAi.provider]}`}
                    onClick={() => rewrite.mutate()}
                  >
                    <Sparkles /> {rewrite.isPending ? "Writing" : "Rewrite with AI"}
                  </Button>
                )}
                <Button
                  variant={ciReleases ? "default" : "outline"}
                  size="control"
                  disabled={inRun || refusal !== null || pushTag.isPending || save.isPending || name === release.tag}
                  title={
                    inRun
                      ? "Part of the release run"
                      : (refusal ?? `Push ${tag.trim()} at ${release.sha?.slice(0, 7)} to origin`)
                  }
                  onClick={() => {
                    pushTag.reset();
                    setConfirming(true);
                  }}
                >
                  <Tag /> Push tag
                </Button>
              </div>
              {draftRefusal && name !== release.tag && <p className="text-xs text-bad">{draftRefusal}</p>}
              {[...new Set([...(release.tag ? [release.tag] : []), ...listed.map((item) => item.tag)])]
                .filter((candidate) => candidate !== name)
                .map((candidate) => (
                  <Button
                    key={candidate}
                    variant="outline"
                    size="xs"
                    className="mr-1 font-mono"
                    disabled={save.isPending || rewrite.isPending || pushTag.isPending}
                    onClick={() => selectTag(candidate)}
                  >
                    {candidate}
                  </Button>
                ))}
              {inRun && (
                <p className="text-xs text-muted-foreground">
                  Part of the release run, which pushes its tag; follow it on the release train.
                </p>
              )}
              <ErrorText
                error={rewrite.error ?? fetchTags.error ?? save.error}
                history={Boolean(rewrite.error ?? save.error)}
              />
              {release.slug && name && (
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {status.isFetching && <span role="status">Checking GitHub release…</span>}
                  {!status.isFetching && status.isSuccess && !saved && <span>No GitHub release for {name}</span>}
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={status.isFetching || checkedTag !== name || save.isPending}
                    onClick={() => {
                      void status.refetch();
                      void links.refetch();
                      fetchClone(release.key);
                    }}
                  >
                    <RefreshCw /> Refresh release
                  </Button>
                </div>
              )}
              <ErrorText error={status.error ?? links.error} />
              {saved && release.slug ? (
                <SavedRelease
                  key={saved.id}
                  release={saved}
                  slug={release.slug}
                  expected={expected}
                  prepared={saved.sha === assessedSha && notes ? notes : null}
                  editable={ownsDraft && saved.draft && Boolean(saved.sha)}
                  saving={save.isPending}
                  onOpen={() => {
                    if (saved.draft && status.data?.tagSha === null) setAwaitingTag(saved.tag);
                  }}
                  onSave={(notes, previous, sha, done) =>
                    save.mutate(
                      { tag: saved.tag, sha, notes, previous: { id: saved.id, notes: previous } },
                      {
                        onSuccess: () => {
                          done();
                          if (edited === notes && assessedSha === sha) setNotes(null);
                        },
                      },
                    )
                  }
                />
              ) : (
                <>
                  {release.slug && name && <ReleaseTarget slug={release.slug} sha={assessedSha} />}
                  {targetMismatch && (
                    <p className="text-xs text-bad">This tag points to a different commit on GitHub.</p>
                  )}
                  {canPrepare && (release.commitCount > 0 || release.slug) && (
                    <>
                      <RestoredDraft restored={restored} onDiscard={() => setNotes(null)} />
                      <MarkdownRepo value={release.slug}>
                        <MarkdownEditor
                          data-draft-key={draftKey}
                          label="Release notes"
                          className="min-h-40 font-mono text-xs"
                          activityClassName={
                            rewrite.isPending ? "ai-writing" : flashing.has("notes") ? "ai-written" : undefined
                          }
                          value={notes}
                          onChange={setNotes}
                          readOnly={save.isPending}
                          images={false}
                        />
                      </MarkdownRepo>
                      {release.slug && !inRun && (
                        <Button
                          size="control"
                          disabled={
                            !assessedSha ||
                            !status.isSuccess ||
                            status.isFetching ||
                            targetMismatch ||
                            save.isPending ||
                            pushTag.isPending ||
                            rewrite.isPending
                          }
                          onClick={() =>
                            assessedSha &&
                            save.mutate(
                              { tag: name, sha: assessedSha, notes, previous: null },
                              { onSuccess: () => setNotes(null) },
                            )
                          }
                        >
                          {save.isPending ? "Creating draft" : "Create GitHub draft"}
                        </Button>
                      )}
                    </>
                  )}
                </>
              )}
              {release.slug && config && <ExpectedReleaseAssets slug={release.slug} names={expected} />}
            </div>
          )}
        </div>
      )}
      <Dialog open={confirming} onOpenChange={(next) => !next && !pushTag.isPending && setConfirming(false)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              Push {tag.trim()} to {release.slug ?? release.name}?
            </DialogTitle>
            <DialogDescription>
              A plain tag at {release.sha?.slice(0, 7)}, the commit of {release.defaultBranch ?? "the default branch"}{" "}
              that the board assessed. {MODE[release.mode].after}
            </DialogDescription>
          </DialogHeader>
          <ErrorText error={pushTag.error} />
          <DialogFooter>
            <Button variant="outline" disabled={pushTag.isPending} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button disabled={refusal !== null || pushTag.isPending} onClick={() => pushTag.mutate(tag.trim())}>
              <Tag /> {pushTag.isPending ? "Pushing" : "Push tag"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </li>
  );
}

/** Why the release train could not be read, with a way to read it again. */
function ReleaseFailed({ error, onRetry }: { error: Error; onRetry: () => void }) {
  return (
    <div className="space-y-2 rounded-lg border bg-card p-3">
      <h2 className="text-sm font-medium">Could not load the release train</h2>
      <ErrorText error={error} />
      <Button variant="outline" size="sm" onClick={onRetry}>
        <RefreshCw /> Try again
      </Button>
    </div>
  );
}

/** Says that the release data on the page is from before a refresh that failed. */
function RefreshFailed({ error }: { error: Error | null }) {
  return error && <ErrorText error={`Could not refresh, so this may be out of date. ${error.message}`} />;
}

/** Hides the text of a toolbar button, leaving its icon and tooltip, when the row lacks the room for it. */
const TOOLBAR_TEXT = "@max-[66rem]/toolbar:sr-only";

/** The release train tab: libraries in the order to release them, each with its state, changelog and next tag. */
export function ReleasesTab({
  now,
  rows,
  group = null,
}: {
  now: number;
  rows: RepoRow[];
  /** The repo group the train is narrowed to; the order and blocking still count every repo. */
  group?: RepoGroup | null;
}) {
  const { report: releases, lastError } = useReleases();
  const fetchAll = useFetchReleases(true);
  const run = useReleaseRun();
  const [planning, setPlanning] = useState(false);
  // in the address, so back and reload keep them
  const query = useHashQuery();
  const state = STATES.find((name) => name === query.get("state")) ?? "all";
  const needle = query.get("q") ?? "";
  const setNeedle = (q: string) => setHashQuery({ q });
  const setState = (next: ReleaseState | "all") => setHashQuery({ state: next === "all" ? undefined : next });
  if (releases.error) return <ReleaseFailed error={releases.error} onRetry={() => void releases.refetch()} />;
  if (releases.isPending) return <ReleaseLoading lastError={lastError} />;
  if (releases.data.length === 0) {
    return (
      <div className="space-y-2">
        <VersionDrift rows={rows} />
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          No clone on the board has a pyproject.toml or package.json with a package name.
        </p>
      </div>
    );
  }
  const train = groupRows(releases.data, group);
  if (train.length === 0) {
    return (
      <div className="space-y-2">
        <VersionDrift rows={rows} />
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          No clone of the group {group?.name} has a pyproject.toml or package.json with a package name.
        </p>
      </div>
    );
  }
  const shown = filterReleases(train, state, needle);
  const count = (name: ReleaseState) => train.filter((release) => release.state === name).length;
  return (
    <section aria-label="Release train" className="space-y-2">
      <RefreshFailed error={lastError} />
      <div className="@container/toolbar">
        <div className="flex flex-wrap items-center gap-2">
          <FilterBox value={needle} onChange={setNeedle} label="Filter libraries" className="sm:w-56" />
          <Segmented
            label="Release state"
            value={state}
            options={[
              { value: "all", label: <Counted count={train.length}>all</Counted> },
              ...STATES.filter((name) => count(name) > 0).map((name) => ({
                value: name,
                title: STATE[name].label,
                label: (
                  <Counted count={count(name)}>
                    <StateIcon state={name} />
                    <span className="@max-[50rem]/toolbar:sr-only">{STATE[name].label}</span>
                  </Counted>
                ),
              })),
            ]}
            onChange={setState}
          />
          <Button
            variant="outline"
            size="control"
            className="ml-auto"
            disabled={run?.state === "running"}
            title={
              run?.state === "running"
                ? "One release run at a time"
                : "Plan release run: release several repos in order, each once the ones it needs are published"
            }
            onClick={() => setPlanning(true)}
          >
            <Rocket /> <span className={TOOLBAR_TEXT}>Plan release run</span>
          </Button>
          <Button
            variant="outline"
            size="control"
            title="Fetch every clone on the train, for tags and releases made on GitHub"
            disabled={fetchAll.isPending}
            onClick={() => fetchAll.mutate(undefined)}
          >
            <RefreshCw className={cn(fetchAll.isPending && "animate-spin")} />{" "}
            <span className={TOOLBAR_TEXT}>Fetch</span>
          </Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        Upstream first, read from each default branch as last fetched; CI counts only when GitHub reports it for that
        same commit. Optional extras do not hold a release back. Push a tag where CI releases on one; otherwise draft
        the release on GitHub.
      </p>
      {run && <RunPanel run={run} rows={rows} now={now} />}
      <VersionDrift rows={rows} />
      <PlanDialog open={planning} train={releases.data} choices={train} onClose={() => setPlanning(false)} />
      {shown.length === 0 ? (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          No library matches the filter.
        </p>
      ) : (
        <ul className="divide-y overflow-hidden rounded-lg border bg-card">
          {shown.map((release) => (
            <ReleaseCard key={release.key} release={release} now={now} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** The release of one repo, for its own page: the same card as on the train, with the draft open. */
export function RepoRelease({
  repoKey,
  now,
  verifiedVersion,
  initialTag,
}: {
  repoKey: string;
  now: number;
  verifiedVersion?: string;
  initialTag?: string;
}) {
  const { report: releases, lastError } = useReleases(verifiedVersion);
  if (!releases.data) {
    return releases.error ? (
      <ReleaseFailed error={releases.error} onRetry={() => void releases.refetch()} />
    ) : (
      <ReleaseLoading lastError={lastError} />
    );
  }
  const release = releases.data.find((candidate) => candidate.key === repoKey);
  if (!release) {
    return (
      <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
        The default branch has no pyproject.toml or package.json with a package name, so there is nothing to release.
      </p>
    );
  }
  return (
    <div className="space-y-2">
      <RefreshFailed error={releases.error ?? lastError} />
      <ul className="overflow-hidden rounded-lg border bg-card">
        <ReleaseCard key={initialTag} release={release} now={now} defaultOpen initialTag={initialTag} />
      </ul>
    </div>
  );
}
