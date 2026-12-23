/** The commits, pull requests, issues and comments behind a number of the Insights tab, in a dialog. */

import {
  CircleCheck,
  CircleDot,
  GitCommit,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  type LucideIcon,
  MessageSquare,
  ScanEye,
} from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { type InsightEvent, type InsightKind, type InsightPerson, lineTotals } from "../../shared/insights.ts";
import { issueHref, pullHref, repoHref } from "../route.ts";
import { count } from "./InsightPlots.tsx";

const ROW: Record<InsightKind, { icon: LucideIcon; says: string }> = {
  commit: { icon: GitCommit, says: "" },
  "pull-opened": { icon: GitPullRequest, says: "Opened" },
  "pull-merged": { icon: GitMerge, says: "Merged" },
  "pull-closed": { icon: GitPullRequestClosed, says: "Closed" },
  "issue-opened": { icon: CircleDot, says: "Opened" },
  "issue-closed": { icon: CircleCheck, says: "Closed" },
  comment: { icon: MessageSquare, says: "Commented on" },
  "review-comment": { icon: MessageSquare, says: "Commented on the code of" },
  review: { icon: ScanEye, says: "Reviewed" },
};

/** Rows shown at first, and added by each "Show more". */
const PAGE = 100;

/** Lines added and deleted, in the colours of a diff. */
export function LineCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <>
      <span className="text-ok">+{count(additions)}</span> <span className="text-bad">-{count(deletions)}</span>
    </>
  );
}

/** Someone's picture on GitHub, or the first letter of their name. */
export function Avatar({ person, className }: { person: InsightPerson; className?: string }) {
  const look = cn("size-5 shrink-0 rounded-full bg-muted", className);
  return person.avatar ? (
    <img src={person.avatar} alt="" loading="lazy" referrerPolicy="no-referrer" className={look} />
  ) : (
    <span aria-hidden="true" className={cn(look, "grid place-items-center text-[0.6em] font-medium")}>
      {person.name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** The dialog with `events`, each linked to its page in the app. */
export function InsightList({
  title,
  detail,
  events,
  people,
  repoKey,
  slug,
  onClose,
}: {
  title: string;
  /** What the list is narrowed to, such as a week or a person. */
  detail: string;
  /** In the order to show them. */
  events: InsightEvent[];
  people: Map<string, InsightPerson>;
  repoKey: string;
  /** The repo on GitHub, for the links of pull requests and issues. */
  slug: string | null;
  onClose: () => void;
}) {
  const [shown, setShown] = useState(PAGE);
  const lines = lineTotals(events);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85vh] grid-rows-[auto_minmax(0,1fr)] sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {title}{" "}
            <span className="font-normal text-muted-foreground tabular-nums">{events.length.toLocaleString()}</span>
          </DialogTitle>
          <DialogDescription>
            {detail}
            {lines.additions + lines.deletions > 0 && (
              <span className="ml-2 tabular-nums">
                <LineCounts {...lines} />
              </span>
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="-mx-4 overflow-y-auto border-t">
          {events.length === 0 && <p className="p-6 text-center text-muted-foreground">Nothing here.</p>}
          <ul className="divide-y">
            {events.slice(0, shown).map((event, index) => {
              const { icon: Icon, says } = ROW[event.kind];
              const person = people.get(event.who);
              const href = event.sha
                ? repoHref(repoKey, { tab: "commits", commit: event.sha })
                : slug && event.number
                  ? (event.pull ? pullHref : issueHref)(slug, event.number)
                  : undefined;
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: two comments can share a second, and rows only join at the end
                <li key={`${event.kind}:${event.sha ?? event.number}:${event.at}:${index}`}>
                  <a
                    href={href}
                    className="flex items-center gap-2 px-4 py-2 outline-none hover:bg-muted/50 focus-visible:bg-muted"
                  >
                    <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 max-sm:line-clamp-2 max-sm:wrap-anywhere sm:truncate">
                      {says && <span className="text-muted-foreground">{says} </span>}
                      {event.title || `#${event.number}`}
                      <span className="ml-1.5 text-xs text-muted-foreground">
                        {event.sha ? event.sha.slice(0, 7) : event.title ? `#${event.number}` : ""}
                      </span>
                    </span>
                    {event.files.length > 0 && (
                      <span className="hidden text-xs whitespace-nowrap tabular-nums sm:inline">
                        <LineCounts {...event} />
                      </span>
                    )}
                    {person && (
                      <span title={person.name} className="flex">
                        <Avatar person={person} />
                        <span className="sr-only">{person.name}</span>
                      </span>
                    )}
                    <time
                      dateTime={new Date(event.at).toISOString()}
                      className="w-20 shrink-0 text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums"
                    >
                      {new Date(event.at).toLocaleDateString(undefined, {
                        day: "numeric",
                        month: "short",
                        year: "2-digit",
                      })}
                    </time>
                  </a>
                </li>
              );
            })}
          </ul>
          {events.length > shown && (
            <div className="border-t p-3 text-center">
              <Button variant="outline" size="sm" onClick={() => setShown(shown + PAGE)}>
                Show {Math.min(PAGE, events.length - shown)} more
              </Button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
