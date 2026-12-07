/**
 * The release train: the repos on the board that publish a package, upstream first, with what each
 * has had since its latest tag and a release draft to open on GitHub. redpaw never tags itself.
 */

import { useMutation } from "@tanstack/react-query";
import { ExternalLink, GitPullRequest, RefreshCw, Search, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { changelog, newReleaseUrl } from "../../shared/releases.ts";
import { AI_PROVIDERS, type ReleaseRepo, type ReleaseState } from "../../shared/types.ts";
import { ago, post, useConfig, useFetchReleases, useReleases } from "../api.ts";
import { repoHref } from "../route.ts";
import { ErrorText, TEXTAREA } from "./form.tsx";
import { ChecksLink } from "./status.tsx";

const STATE: Record<ReleaseState, { label: string; variant: "default" | "secondary" | "destructive" | "outline" }> = {
  ready: { label: "ready to release", variant: "default" },
  pending: { label: "CI running", variant: "secondary" },
  blocked: { label: "blocked by upstream", variant: "secondary" },
  failing: { label: "CI failing", variant: "destructive" },
  released: { label: "released", variant: "outline" },
};

/** The states in the order the filter offers them. */
const STATES: ReleaseState[] = ["ready", "failing", "pending", "blocked", "released"];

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
}: {
  release: ReleaseRepo;
  now: number;
  /** Show the release draft without a click. */
  defaultOpen?: boolean;
}) {
  const config = useConfig();
  const [open, setOpen] = useState(defaultOpen);
  const [tag, setTag] = useState(release.nextTag);
  const more = release.commitCount - release.commits.length;
  const [notes, setNotes] = useState(
    () => changelog(release.commits) + (more > 0 ? `\n\n...and ${more} older commits` : ""),
  );
  const rewrite = useMutation({
    mutationFn: () => post<{ summary: string }>("/api/releases/changelog", { key: release.key }),
    onSuccess: (data) => setNotes(data.summary),
  });
  const aiOn = config !== undefined && config.summaryAi.provider !== "none";
  const state = STATE[release.state];
  // after the draft opens on GitHub, fetch the clone each time the user comes back, until its new tag shows
  const fetchTags = useFetchReleases();
  const [awaitingFrom, setAwaitingFrom] = useState<string | null | undefined>(undefined);
  const fetchClone = fetchTags.mutate;
  useEffect(() => {
    if (awaitingFrom === undefined) return;
    if (release.tag !== awaitingFrom) {
      setAwaitingFrom(undefined);
      return;
    }
    const onFocus = () => fetchClone(release.key);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [awaitingFrom, release.tag, release.key, fetchClone]);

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
        <Badge variant={state.variant}>{state.label}</Badge>
        {release.cycle && (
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
      {release.needs.length > 0 && <div className="text-xs text-muted-foreground">Needs {linkList(release.needs)}</div>}
      {release.neededBy.length > 0 && (
        <div className="text-xs text-muted-foreground">
          Used by{" "}
          {release.neededBy.map((link) => (link.spec ? `${link.name} (asks ${link.spec})` : link.name)).join(", ")}
        </div>
      )}
      {release.error && <p className="text-xs text-destructive">{release.error}</p>}
      {release.commitCount > 0 && (
        <div className="space-y-2">
          <Button variant="ghost" size="xs" onClick={() => setOpen(!open)}>
            {open ? "Hide release draft" : "Release draft"}
          </Button>
          {open && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Input
                  aria-label="Tag"
                  className="h-7 w-32 font-mono"
                  value={tag}
                  onChange={(event) => setTag(event.target.value)}
                />
                {aiOn && (
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={rewrite.isPending}
                    title={`Sends the commit messages to ${AI_PROVIDERS[config.summaryAi.provider]}`}
                    onClick={() => rewrite.mutate()}
                  >
                    <Sparkles /> {rewrite.isPending ? "Writing" : "Rewrite with AI"}
                  </Button>
                )}
                {release.slug && release.defaultBranch && tag.trim() && (
                  <Button variant="outline" size="xs" asChild>
                    <a
                      href={newReleaseUrl(release.slug, tag.trim(), release.defaultBranch, notes)}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => setAwaitingFrom(release.tag)}
                    >
                      <ExternalLink /> Draft release on GitHub
                    </a>
                  </Button>
                )}
              </div>
              <ErrorText error={rewrite.error ?? fetchTags.error} />
              <textarea
                aria-label="Release notes"
                className={`${TEXTAREA} min-h-40 font-mono text-xs`}
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
              />
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** The release train tab: libraries in the order to release them, each with its state, changelog and next tag. */
export function ReleasesTab({ now }: { now: number }) {
  const releases = useReleases();
  const fetchAll = useFetchReleases();
  const [state, setState] = useState<ReleaseState | "all">("all");
  const [needle, setNeedle] = useState("");
  if (releases.error) return <ErrorText error={releases.error} />;
  if (releases.isPending) return <p className="text-sm text-muted-foreground">Reading the release train</p>;
  if (releases.data.length === 0) {
    return (
      <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
        No clone on the board has a pyproject.toml or package.json with a package name.
      </p>
    );
  }
  const shown = filterReleases(releases.data, state, needle);
  const count = (name: ReleaseState) => releases.data.filter((release) => release.state === name).length;
  const chip = (name: ReleaseState | "all", label: string, total: number) => (
    <button
      key={name}
      type="button"
      aria-pressed={state === name}
      onClick={() => setState(state === name ? "all" : name)}
      className={cn(
        "flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs",
        state === name ? "border-foreground bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    >
      {label} <span className="tabular-nums text-muted-foreground">{total}</span>
    </button>
  );
  return (
    <section aria-label="Release train" className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-56">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={needle}
            onChange={(event) => setNeedle(event.target.value)}
            placeholder="Filter libraries"
            aria-label="Filter libraries"
            className="pl-8"
          />
        </div>
        {chip("all", "all", releases.data.length)}
        {STATES.filter((name) => count(name) > 0).map((name) => chip(name, STATE[name].label, count(name)))}
        <Button
          variant="outline"
          size="sm"
          className="ml-auto"
          title="Fetch every clone on the train, for tags and releases made on GitHub"
          disabled={fetchAll.isPending}
          onClick={() => fetchAll.mutate(undefined)}
        >
          <RefreshCw className={cn(fetchAll.isPending && "animate-spin")} /> Fetch
        </Button>
      </div>
      <ErrorText error={fetchAll.error} />
      <p className="text-xs text-muted-foreground">
        Upstream first, read from each default branch as last fetched. Tags and releases are made on GitHub.
      </p>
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
export function RepoRelease({ repoKey, now }: { repoKey: string; now: number }) {
  const releases = useReleases();
  if (releases.error) return <ErrorText error={releases.error} />;
  if (releases.isPending) return <p className="text-sm text-muted-foreground">Reading the release train</p>;
  const release = releases.data.find((candidate) => candidate.key === repoKey);
  if (!release) {
    return (
      <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
        The default branch has no pyproject.toml or package.json with a package name, so there is nothing to release.
      </p>
    );
  }
  return (
    <ul className="overflow-hidden rounded-lg border bg-card">
      <ReleaseCard release={release} now={now} defaultOpen />
    </ul>
  );
}
