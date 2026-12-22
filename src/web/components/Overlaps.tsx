/** Work in progress that conflicts with other work in progress (ADR 0032), on a row and on a page. */

import { TriangleAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { Overlap } from "../../shared/nextUp.ts";
import type { Collision, CollisionSide } from "../../shared/types.ts";
import { pullHref } from "../route.ts";

/** What the side of `collisions` that `is` picks conflicts with. */
export function overlapsOf(collisions: Collision[], is: (side: CollisionSide, pair: Collision) => boolean): Overlap[] {
  return collisions.flatMap((pair) => {
    if (is(pair.a, pair)) return [{ with: pair.b, files: pair.files }];
    return is(pair.b, pair) ? [{ with: pair.a, files: pair.files }] : [];
  });
}

/** "#15" for a pull request, the branch name for a worktree without one. */
export function sideName({ pull, branch }: CollisionSide): string {
  return pull ? `#${pull.number}` : branch;
}

/** "#15 in a.ts, b.ts", one line per overlap, for a tooltip. */
function overlapLines(overlaps: Overlap[]): string {
  return overlaps
    .map((overlap) => `Would conflict with ${sideName(overlap.with)} in ${overlap.files.join(", ")}`)
    .join("\n");
}

/** A chip naming what a row's branch would conflict with; the files are in its tooltip. */
export function OverlapBadge({ overlaps }: { overlaps: Overlap[] }) {
  const [first, ...rest] = overlaps;
  if (!first) return null;
  return (
    <Badge variant="outline" className="max-w-48 text-warn" title={overlapLines(overlaps)}>
      <span className="truncate">
        overlaps {sideName(first.with)}
        {rest.length > 0 && ` +${rest.length}`}
      </span>
    </Badge>
  );
}

/** The other work a pull request would conflict with, each with the files. */
export function OverlapNotice({ slug, overlaps }: { slug: string; overlaps: Overlap[] }) {
  if (overlaps.length === 0) return null;
  return (
    <div className="flex gap-2 rounded-lg border p-3 text-sm">
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
      <div className="min-w-0 space-y-1">
        <p>Whichever lands second will have conflicts to resolve:</p>
        <ul className="space-y-1">
          {overlaps.map(({ with: other, files }) => (
            <li key={other.pull?.url ?? other.branch} className="wrap-anywhere">
              {other.pull ? (
                <a href={pullHref(slug, other.pull.number)} className="underline underline-offset-2">
                  #{other.pull.number} {other.pull.title}
                </a>
              ) : (
                <>
                  <span className="font-mono">{other.branch}</span> in a worktree
                </>
              )}
              <span className="text-muted-foreground"> in {files.join(", ")}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
