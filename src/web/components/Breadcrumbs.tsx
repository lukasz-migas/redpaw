/** Where a page sits: the board, then the repo for a page that belongs to one. */

import { ArrowLeft, ChevronRight } from "lucide-react";
import { boardHref, type RepoParams, repoHref } from "../route.ts";

export function Breadcrumbs({
  slug,
  repoTab,
}: {
  /** The repo the page belongs to, as owner/name; a repo page leaves it out, since its title names it. */
  slug?: string;
  /** The tab of the repo page its link opens. */
  repoTab?: RepoParams["tab"];
}) {
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
      <a href={boardHref()} className="inline-flex shrink-0 items-center gap-1 hover:text-foreground">
        <ArrowLeft className="size-3.5" /> Board
      </a>
      {slug && (
        <>
          <ChevronRight className="size-3 shrink-0" />
          <a href={repoHref(slug.toLowerCase(), { tab: repoTab })} className="truncate hover:text-foreground">
            {slug}
          </a>
        </>
      )}
    </nav>
  );
}
