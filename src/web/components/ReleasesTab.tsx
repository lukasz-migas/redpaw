/**
 * The release train: the repos on the board that publish a package, upstream first, with what each
 * has had since its latest tag and a release draft to open on GitHub. redpaw never tags itself.
 */

import { useMutation } from "@tanstack/react-query";
import { ExternalLink, GitPullRequest, Sparkles } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { changelog, newReleaseUrl } from "../../shared/releases.ts";
import { AI_PROVIDERS, type ReleaseRepo, type ReleaseState } from "../../shared/types.ts";
import { ago, post, useConfig, useReleases } from "../api.ts";
import { repoHref } from "../route.ts";
import { ErrorText, TEXTAREA } from "./form.tsx";
import { CheckIcon } from "./status.tsx";

const STATE: Record<ReleaseState, { label: string; variant: "default" | "secondary" | "destructive" | "outline" }> = {
  ready: { label: "ready to release", variant: "default" },
  pending: { label: "CI running", variant: "secondary" },
  blocked: { label: "blocked by upstream", variant: "secondary" },
  failing: { label: "CI failing", variant: "destructive" },
  released: { label: "released", variant: "outline" },
};

/** "a (>=1.0), b" for a list of linked repos. */
function linkList(links: ReleaseRepo["needs"]): string {
  return links.map((link) => (link.spec ? `${link.name} ${link.spec}` : link.name)).join(", ");
}

function ReleaseCard({ release, now }: { release: ReleaseRepo; now: number }) {
  const config = useConfig();
  const [open, setOpen] = useState(false);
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

  return (
    <li className="space-y-1.5 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <a href={repoHref(release.key)} className="font-medium hover:underline">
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
          <CheckIcon state={release.checks} />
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
                    >
                      <ExternalLink /> Draft release on GitHub
                    </a>
                  </Button>
                )}
              </div>
              <ErrorText error={rewrite.error} />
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
  if (releases.error) return <ErrorText error={releases.error} />;
  if (releases.isPending) return <p className="text-sm text-muted-foreground">Reading the release train</p>;
  if (releases.data.length === 0) {
    return (
      <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
        No clone on the board has a pyproject.toml or package.json with a package name.
      </p>
    );
  }
  return (
    <section aria-label="Release train" className="space-y-2">
      <p className="text-xs text-muted-foreground">
        Upstream first, read from each default branch as last fetched. Tags and releases are made on GitHub.
      </p>
      <ul className="divide-y overflow-hidden rounded-lg border bg-card">
        {releases.data.map((release) => (
          <ReleaseCard key={release.key} release={release} now={now} />
        ))}
      </ul>
    </section>
  );
}
