/** How a repo of the release train stands, as a pill: shared by the train and the plan of a release run. */

import {
  CircleQuestionMark,
  CircleX,
  LoaderCircle,
  type LucideIcon,
  OctagonPause,
  PackageCheck,
  Rocket,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { ReleaseRepo, ReleaseState } from "../../shared/types.ts";

export const STATE: Record<
  ReleaseState,
  { label: string; variant: "default" | "secondary" | "destructive" | "outline"; icon: LucideIcon; tone: string }
> = {
  ready: { label: "ready to release", variant: "default", icon: Rocket, tone: "text-ok" },
  pending: { label: "CI running", variant: "secondary", icon: LoaderCircle, tone: "animate-spin text-warn" },
  blocked: { label: "blocked by upstream", variant: "secondary", icon: OctagonPause, tone: "text-warn" },
  failing: { label: "CI failing", variant: "destructive", icon: CircleX, tone: "text-bad" },
  released: { label: "released", variant: "outline", icon: PackageCheck, tone: "text-muted-foreground" },
  unknown: { label: "unknown", variant: "outline", icon: CircleQuestionMark, tone: "text-muted-foreground/60" },
};

/** The states in the order the filter offers them, and the plan sorts by. */
export const STATES: ReleaseState[] = ["ready", "failing", "pending", "blocked", "unknown", "released"];

/** The icon of a release state, coloured by how it stands. */
export function StateIcon({ state }: { state: ReleaseState }) {
  const { icon: Icon, tone } = STATE[state];
  return <Icon aria-hidden className={cn("size-3 shrink-0", tone)} />;
}

/** The pill of a repo's release state, with what CI says on hover. */
export function StateBadge({ release }: { release: ReleaseRepo }) {
  const state = STATE[release.state];
  return (
    <Badge variant={state.variant} title={release.checksNote}>
      <StateIcon state={release.state} />
      {state.label}
    </Badge>
  );
}
