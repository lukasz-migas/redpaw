/** Where a page sits: the board, then the repo for a page that belongs to one. */

import { ArrowLeft, ChevronRight } from "lucide-react";
import { repoListAddress } from "../listPlace.ts";
import { boardHref, type Route, repoHref } from "../route.ts";

const REPO_TABS = { pull: "pulls", issue: "issues", run: "actions" } as const;

/**
 * Shows the board link and, on a detail route, a link to the corresponding repository tab, with the
 * search and filters it had when the page was opened from there.
 */
export function Breadcrumbs({ route }: { route?: Route }) {
  const detail = route && route.page !== "repo" ? route : null;
  const key = detail?.slug.toLowerCase() ?? "";
  const tab = detail ? REPO_TABS[detail.page] : "";
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
      <a href={boardHref()} className="inline-flex shrink-0 items-center gap-1 hover:text-foreground">
        <ArrowLeft className="size-3.5" /> Board
      </a>
      {detail && (
        <>
          <ChevronRight className="size-3 shrink-0" />
          <a href={repoListAddress(key, tab) ?? repoHref(key, { tab })} className="truncate hover:text-foreground">
            {detail.slug}
          </a>
        </>
      )}
    </nav>
  );
}
