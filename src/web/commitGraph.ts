import type { CommitSummary } from "../shared/types.ts";

interface Span {
  /** Row where the lane first leaves a commit, or joins an existing curve. */
  from: number;
  /** Row of the parent, or one past the displayed history. */
  to: number;
  /** A first parent can extend the same lane straight from the node. */
  straight: boolean;
}

interface Edge {
  from: number;
  to: number;
  /** Parent outside the history being shown. */
  boundary: boolean;
}

export interface CommitGraphLayout {
  rows: { lane: number; edges: Edge[] }[];
  /** Vertical runs in row order per lane, for finding the visible portion without scanning the history. */
  lanes: Span[][];
}

/** Assign lanes to a child-before-parent log using only its commit and parent IDs. */
export function layoutCommitGraph(
  commits: readonly Pick<CommitSummary, "sha" | "parents">[],
  more: boolean,
): CommitGraphLayout {
  const lanes: Span[][] = [];
  const available = new Set<number>();
  const pending = new Map<string, { lane: number; span: Span }>();
  const visible = more ? null : new Set(commits.map(({ sha }) => sha));

  const takeLane = (): number => {
    const lane = available.values().next().value;
    if (lane !== undefined) {
      available.delete(lane);
      return lane;
    }
    return lanes.push([]) - 1;
  };

  const rows = commits.map(({ sha, parents }, row) => {
    const incoming = pending.get(sha);
    const lane = incoming?.lane ?? takeLane();
    if (incoming) {
      incoming.span.to = row;
      pending.delete(sha);
    }

    const edges: Edge[] = [];
    let continued = false;
    let vacated: number | undefined;
    for (const [index, parent] of [...new Set(parents)].entries()) {
      const target = pending.get(parent);
      const straight = index === 0;
      if (target && (!straight || target.lane < lane)) {
        edges.push({ from: lane, to: target.lane, boundary: false });
        continue;
      }

      const next = straight ? lane : takeLane();
      const boundary = visible !== null && !visible.has(parent);
      if (!boundary) {
        const span: Span = { from: row, to: commits.length, straight };
        lanes[next]?.push(span);
        pending.set(parent, { lane: next, span });
        continued ||= straight;
      }
      if (target) {
        // Bring an already active first parent into the left-hand lane, preserving the main line.
        target.span.to = row;
        vacated = target.lane;
        edges.push({ from: target.lane, to: lane, boundary: false });
      } else if (boundary || !straight) {
        edges.push({ from: lane, to: next, boundary });
      }
    }

    if (!continued) available.add(lane);
    if (vacated !== undefined) available.add(vacated);
    for (const edge of edges) {
      if (edge.boundary) available.add(edge.to);
    }
    return { lane, edges };
  });
  return { rows, lanes };
}
