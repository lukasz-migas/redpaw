import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { StackedPull, StackPlan } from "../../shared/types.ts";
import { pullHref } from "../route.ts";
import { PullStateIcon } from "./status.tsx";

/**
 * The pull requests of a stack, given bottom first and drawn with the top one first, as GitHub does,
 * down to the branch they go into. `current` marks one of them; `top` is one not created yet.
 */
export function StackList({
  slug,
  pulls,
  base,
  current,
  top,
}: {
  slug: string;
  pulls: StackedPull[];
  base: string;
  current?: number;
  top?: ReactNode;
}) {
  return (
    <ol aria-label="Stack, top first" className="divide-y overflow-hidden rounded-lg border bg-card text-sm">
      {top && <li className="bg-muted px-3 py-1.5 font-medium wrap-anywhere">{top}</li>}
      {pulls.toReversed().map((pull) => (
        <li
          key={pull.number}
          aria-current={pull.number === current ? "true" : undefined}
          className={cn("flex items-start gap-1.5 px-3 py-1.5", pull.number === current && "bg-muted font-medium")}
        >
          <span className="mt-0.5 flex shrink-0">
            <PullStateIcon state={pull.state} isDraft={pull.isDraft} />
          </span>
          <a href={pullHref(slug, pull.number)} className="min-w-0 wrap-anywhere hover:underline">
            <span className="tabular-nums">#{pull.number}</span> {pull.title}
          </a>
        </li>
      ))}
      <li className="px-3 py-1.5 text-xs text-muted-foreground">
        into <span className="font-mono wrap-anywhere">{base}</span>
      </li>
    </ol>
  );
}

/** What a stack plan does, or why it cannot be done, in a sentence. */
export function stackPlanInWords({ under, joins, added, blocked }: StackPlan): string {
  if (blocked) return `It cannot be stacked: ${blocked}.`;
  if (joins === null) return `GitHub makes a new stack of ${under.length + 1} pull requests.`;
  const along = added.length > 0 ? `, together with ${added.map((number) => `#${number}`).join(", ")}` : "";
  return `It joins the stack that is there already, on top${along}.`;
}
