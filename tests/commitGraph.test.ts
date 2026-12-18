import { describe, expect, it } from "vitest";
import { layoutCommitGraph } from "../src/web/commitGraph.ts";

const commit = (sha: string, ...parents: string[]) => ({ sha, parents });

describe("commit graph layout", () => {
  it("keeps the first-parent line on the left when the side branch is listed first", () => {
    const graph = layoutCommitGraph(
      [commit("merge", "main", "side"), commit("side", "base"), commit("main", "base"), commit("base")],
      false,
    );
    expect(graph.rows.map(({ lane }) => lane)).toEqual([0, 1, 0, 0]);
    expect(graph.rows[0]?.edges).toEqual([{ from: 0, to: 1, boundary: false }]);
    expect(graph.rows[2]?.edges).toEqual([{ from: 1, to: 0, boundary: false }]);
    expect(graph.lanes).toEqual([
      [
        { from: 0, to: 2, straight: true },
        { from: 2, to: 3, straight: true },
      ],
      [
        { from: 0, to: 1, straight: false },
        { from: 1, to: 2, straight: true },
      ],
    ]);
  });

  it("joins a parent in an existing lane without allocating a duplicate", () => {
    const graph = layoutCommitGraph(
      [commit("merge", "main", "side"), commit("main", "base"), commit("side", "base"), commit("base")],
      false,
    );
    expect(graph.rows.map(({ lane }) => lane)).toEqual([0, 0, 1, 0]);
    expect(graph.rows[2]?.edges).toEqual([{ from: 1, to: 0, boundary: false }]);
    expect(graph.lanes[1]).toEqual([{ from: 0, to: 2, straight: false }]);
  });

  it("continues a partial page and marks parents excluded from a complete view", () => {
    const commits = [commit("merge", "main", "side"), commit("side", "base")];
    const partial = layoutCommitGraph(commits, true);
    const full = layoutCommitGraph([...commits, commit("main", "base"), commit("base")], false);
    expect(partial.rows).toEqual(full.rows.slice(0, commits.length));
    expect(partial.lanes[0]).toEqual([{ from: 0, to: commits.length, straight: true }]);

    const filtered = layoutCommitGraph(commits, false);
    expect(filtered.rows[0]?.edges).toContainEqual({ from: 0, to: 0, boundary: true });
    expect(filtered.rows[1]?.edges).toEqual([{ from: 1, to: 1, boundary: true }]);
    expect(filtered.lanes[0]).toEqual([]);
  });

  it("keeps every parent of a wide octopus merge and reuses lanes across disconnected histories", () => {
    const tips = Array.from({ length: 128 }, (_, index) => `side-${index}`);
    const graph = layoutCommitGraph(
      [commit("merge", ...tips), ...tips.map((sha) => commit(sha)), commit("unrelated")],
      false,
    );
    expect(graph.lanes).toHaveLength(tips.length);
    expect(graph.rows[0]?.edges.map(({ to }) => to)).toEqual(tips.slice(1).map((_, index) => index + 1));
    expect(graph.rows.slice(1, -1).map(({ lane }) => lane)).toEqual(tips.map((_, index) => index));
    expect(graph.rows.at(-1)).toEqual({ lane: 0, edges: [] });
  });
});
